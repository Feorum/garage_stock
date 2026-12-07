import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { dayLabel, instantLabel, taskName, type GarageClient } from './shift-model';
import { decimal, hundredths, money } from './pay-model';
import { errorText, isConflict, read, type Mutate, type OwnerOrder, type Staff } from './owner-model';
import { MechanicRates } from './mechanic-rates';
import './order-payroll.css';

type Amount = number | null;
interface Person { mechanic_id: string; name: string }
interface Worker extends Person {
  automatic_kopeks: Amount; override_kopeks: Amount; kopeks: Amount;
  direct_kopeks?: Amount; stage_kopeks?: Amount; automatic_stage_kopeks?: Amount; rounding_kopeks?: Amount;
}
interface Line {
  task_id: string; work_date: string; basis_kopeks: Amount;
  manual_shares?: (Pick<Person, 'mechanic_id'> & { name?: string; kopeks?: Amount })[] | null;
  people: (Person & { rate_bp: Amount; payout_kopeks?: Amount })[];
}
export interface Payroll {
  applicable: boolean; historical?: boolean; wrapping_steps?: boolean; confirmed_wrapping_steps?: boolean; closed: boolean; version: number; token: string;
  prep_ids: string[]; heat_ids: string[]; people: Worker[]; lines: Line[];
  basis_kopeks: Amount; cap_kopeks: Amount; total_kopeks: Amount; excess_kopeks: Amount;
  formula_version?: number; budget_basis_kopeks?: Amount; stage_budget_kopeks?: Amount;
  wrapping_basis_kopeks?: Amount; reserve_basis_kopeks?: Amount; direct_kopeks?: Amount; rounding_kopeks?: Amount;
  reserve_kopeks: Amount; automatic_reserve_kopeks: Amount; override_reserve_kopeks: Amount;
  additional_kopeks: Amount; automatic_additional_kopeks: Amount; override_additional_kopeks: Amount;
  missing_rates: (Person & {work_date: string})[]; missing_prices?: string[];
  history: { version: number; actor_name: string; saved_at: string; operation: string; total_kopeks?: Amount;
    people?: Worker[]; reserve_kopeks?: Amount; additional_kopeks?: Amount }[];
}
interface SaveArgs {
  p_prep_ids: string[]; p_heat_ids: string[]; p_amounts: { mechanic_id: string; kopeks: number }[];
  p_reserve_kopeks: Amount; p_additional_kopeks: Amount;
}
const fmt = (value: Amount | undefined) => value == null ? 'Уточняется' : money(value);
export const payrollRounding = (value: number) => (value > 0 ? '+' : '') + money(value);
function savedInputs(model: Payroll): SaveArgs {
  return { p_prep_ids: model.prep_ids, p_heat_ids: model.heat_ids,
    p_reserve_kopeks: model.override_reserve_kopeks, p_additional_kopeks: model.override_additional_kopeks,
    p_amounts: model.people.flatMap(p => p.override_kopeks == null ? [] : [{ mechanic_id: p.mechanic_id, kopeks: p.override_kopeks }]) };
}
function retainedOverrides(lines: Line[], inputs: SaveArgs) {
  const participants = new Set([...inputs.p_prep_ids, ...inputs.p_heat_ids,
    ...lines.flatMap(line => (line.manual_shares ?? line.people).map(p => p.mechanic_id))]);
  return inputs.p_amounts.filter(p => participants.has(p.mechanic_id));
}
function otherDirectPayouts(people: Worker[], selected: Worker): Amount {
  let total = 0;
  for (const person of people) {
    if (person === selected) continue;
    if (person.direct_kopeks == null) return null;
    total += person.direct_kopeks;
  }
  return total;
}
function RoleField({ name, ids, change, roster, disabled }: { disabled: boolean; name: string; ids: string[]; change(ids: string[]): void; roster: Staff[] }) {
  return <fieldset class="payroll-role" disabled={disabled}><legend>{name} · 3%</legend>
    {ids.length ? <button type="button" class="button" onClick={() => change([])}>Снять отметки</button> : <small>Исполнитель не назначен</small>}
    {roster.map(p => <label key={p.id}><input type="checkbox" checked={ids.includes(p.id)} onChange={e =>
      change(e.currentTarget.checked ? [...ids, p.id] : ids.filter(id => id !== p.id))} />{p.name}</label>)}
  </fieldset>;
}
interface Props { client: GarageClient; order: OwnerOrder; mutate: Mutate; staff: Staff[] }
interface Editor { token: string; inputs: SaveArgs; key: string; label: string; text: string }

function Calculation({ order, client, mutate, staff }: Props) {
  const [model, setModel] = useState<Payroll | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);
  const generation = useRef(0);
  const mounted = useRef(false);
  const sending = useRef(false);
  const amountInput = useRef<HTMLInputElement>(null);
  const amountButton = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (editor && editor.key !== 'roles') {
      amountInput.current?.focus();
      amountInput.current?.select();
    } else if (!editor && amountButton.current) {
      amountButton.current.focus({ preventScroll: true });
      amountButton.current = null;
    }
  }, [editor?.key]);
  const refresh = () => setReload(n => n + 1);
  useEffect(() => {
    mounted.current = true;
    const update = (event: Event) => { if ((event as CustomEvent).detail === order.id) refresh(); };
    window.addEventListener('garage-order-finance-updated', update);
    return () => { mounted.current = false; window.removeEventListener('garage-order-finance-updated', update); };
  }, [order.id]);
  useEffect(() => {
    const call = ++generation.current;
    setLoading(true);
    setFailed(false);
    read<Payroll>(client, 'garage_order_payroll', { p_order_id: order.id }).then(next => {
      if (typeof next?.applicable !== 'boolean') throw new Error();
      if (mounted.current && generation.current === call) setModel(next);
    }).catch(() => { if (mounted.current && generation.current === call) setFailed(true); })
      .finally(() => { if (mounted.current && generation.current === call) setLoading(false); });
  }, [client, order, reload]);
  function begin(key: string, label = '', value?: Amount) {
    if (!model) return;
    setMessage('');
    setEditor({ key, label, token: model.token, inputs: savedInputs(model), text: value == null ? '' : decimal(value) });
  }
  function closeEditor() {
    setEditor(null);
    setMessage('');
  }
  async function save(automatic = false) {
    if (!editor || !model || model.token !== editor.token || failed || loading || sending.current) return;
    const args = { ...editor.inputs };
    if (editor.key === 'roles') {
      args.p_amounts = retainedOverrides(model.lines, args);
    } else {
      const parsed = hundredths(editor.text);
      if (!automatic && parsed == null) return;
      const next = automatic ? null : parsed;
      if (editor.key === 'reserve') args.p_reserve_kopeks = next;
      else if (editor.key === 'additional') args.p_additional_kopeks = next;
      else {
        args.p_amounts = args.p_amounts.filter(row => row.mechanic_id !== editor.key);
        if (next !== null) args.p_amounts.push({ mechanic_id: editor.key, kopeks: next });
      }
    }
    sending.current = true;
    setBusy(true);
    setMessage('');
    try {
      const next = await mutate<Payroll>('garage_save_order_payroll', { p_order_id: order.id, p_expected_token: editor.token, ...args });
      if (mounted.current) {
        generation.current++;
        setModel(next); setLoading(false); setFailed(false); setEditor(null); setMessage('Расчёт сохранён.');
      }
    } catch (err) {
      if (mounted.current) {
        setMessage(errorText(err));
        if (isConflict(err)) refresh();
      }
    } finally { sending.current = false; if (mounted.current) setBusy(false); }
  }
  if (failed && !model) return <p role="alert">Не удалось загрузить расчёт. <button type="button" class="button" onClick={refresh}>Повторить</button></p>;
  if (!model) return <p role="status">Загружаем расчёт…</p>;
  if (model.historical) return <p>Для этого заказа сохранён прежний порядок оплаты. <a href="#pay">Распределение по работам</a></p>;
  if (!model.applicable) return <p>Для этого заказа расчёт по ставкам не применяется.</p>;
  const missingEditorPerson = editor && !['roles', 'reserve', 'additional'].includes(editor.key) &&
    !model.people.some(person => person.mechanic_id === editor.key) ? editor : null;
  const stale = !!editor && (editor.token !== model.token || Boolean(missingEditorPerson));
  const editable = !busy && !loading && !failed && !stale;
  const roster = new Map(staff.map(p => [p.id, p]));
  for (const p of model.people) if (!roster.has(p.mechanic_id)) roster.set(p.mechanic_id, { id: p.mechanic_id, name: p.name });
  const wrappingSteps = model.wrapping_steps ?? order.tasks.some(task =>
    task.status !== 'cancelled' && Boolean(task.work_code) && task.work_code !== 'W19');
  const savedSteps = model.prep_ids.length > 0 || model.heat_ids.length > 0;
  const separateStageBudget = model.formula_version === 2;
  const names = (ids: string[]) => ids.map(id => roster.get(id)?.name || 'Прежний исполнитель').join(', ') || 'Исполнитель не назначен';
  const service = (id: string) => { const task = order.tasks.find(t => t.id === id); return task ? taskName(task) : 'Работа'; };
  const selected = model.people.find(p => p.mechanic_id === editor?.key);
  const amount = editor ? hundredths(editor.text) : null;
  const actual = separateStageBudget ? model.direct_kopeks : model.total_kopeks;
  const otherPayouts = !selected ? null : separateStageBudget ? otherDirectPayouts(model.people, selected)
    : actual == null || selected.kopeks == null ? null : actual - selected.kopeks;
  const stageAllowance = separateStageBudget ? selected?.automatic_stage_kopeks : 0;
  const pendingExcess = amount != null && otherPayouts != null && stageAllowance != null && model.cap_kopeks != null
    ? Math.max(0, otherPayouts + Math.max(0, amount - stageAllowance) - model.cap_kopeks) : 0;
  const automaticAdditional = model.closed ? model.automatic_additional_kopeks
    : model.cap_kopeks == null || actual == null ? null
      : Math.max(0, model.cap_kopeks - actual);
  const additional = model.closed ? model.additional_kopeks : model.override_additional_kopeks ?? automaticAdditional;
  function row(label: string, key: string, current: Amount, auto: Amount, override: Amount, note?: string) {
    const active = editor?.key === key;
    return <div key={key} class={'payroll-amount-row' + (active ? ' is-editing' : '')}><dt>{label}</dt><dd>
      <button class="money-row-value" type="button" hidden={active} disabled={!!editor || !editable}
        aria-label={'Изменить сумму · ' + label}
        onClick={event => { amountButton.current = event.currentTarget; begin(key, label, current); }}>{fmt(current)}</button>
      {active && <form class="money-row-form" onSubmit={event => { event.preventDefault(); void save(); }} onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (!sending.current) closeEditor();
        }
      }}>
        <fieldset disabled={busy}>
          <div class="money-row-controls">
            <input ref={amountInput} aria-label={label + ', BYN'} type="text" inputMode="decimal" required
              autoComplete="off" value={editor.text} onInput={e => setEditor({ ...editor, text: e.currentTarget.value })} />
            <button type="submit" class="button button-primary" aria-label="Сохранить расчёт" disabled={!editable || amount == null}>Сохранить</button>
            <button type="button" class="button" onClick={closeEditor}>Отмена</button>
            <button type="button" class="button" disabled={!editable} onClick={() => void save(true)}>По расчёту</button>
          </div>
        </fieldset>
        {pendingExcess > 0 && <p class="notice">{separateStageBudget
          ? 'После сохранения начисления за основные работы превысят лимит на '
          : 'После сохранения начисления превысят потолок на '}{money(pendingExcess)}.</p>}
        {stale && <p role="alert">Расчёт изменился. Проверьте актуальные суммы и откройте правку заново.</p>}
        {message && <p role="status">{message}</p>}
      </form>}
      {override != null && <small>Вручную · расчёт {fmt(auto)}</small>}
      {note && <small>{note}</small>}
    </dd></div>;
  }
  return <div class="payroll-calculation">
    {failed && <p role="alert">Не удалось обновить расчёт. <button type="button" class="button" onClick={refresh}>Повторить</button></p>}
    {(!model.closed || model.missing_prices?.length || model.missing_rates.length) ? <p class="muted">Предварительный расчёт по выполненным работам.</p> : null}
    {model.missing_prices?.length ? <p class="notice">Для расчёта нужны цены работ: {model.missing_prices.map(service).join(', ')}.</p> : null}
    {model.missing_rates.length > 0 && <p class="notice">Укажите ставки на дату работы: {model.missing_rates.map(r => r.name + ' · ' + dayLabel(r.work_date)).join(', ')}.</p>}
    <dl class="payroll-amounts">
      {separateStageBudget ? <>
        <div><dt>«Цена» работ · прайс Б/н BYN минус 20%</dt><dd>{fmt(model.basis_kopeks)}</dd></div>
        {(wrappingSteps || savedSteps) && <>
          {model.wrapping_basis_kopeks !== model.basis_kopeks && <div><dt>«Цена» оклейки</dt><dd>{fmt(model.wrapping_basis_kopeks)}</dd></div>}
          <div><dt>Подготовка и загрев · по 3% «Цены» оклейки</dt><dd>{fmt(model.stage_budget_kopeks)}{model.stage_budget_kopeks != null && ' за этап'}</dd></div>
          <div><dt>«Цена» за вычетом подготовки и загрева</dt><dd>{fmt(model.budget_basis_kopeks)}</dd></div>
        </>}
        <div><dt>Лимит основных работ · 25%</dt><dd>{fmt(model.cap_kopeks)}</dd></div>
        <div><dt>Начислено за основные работы</dt><dd>{fmt(actual)}</dd></div>
      </> : <>
        <div><dt>Внутренняя «Цена» выполненных работ</dt><dd>{fmt(model.basis_kopeks)}</dd></div>
        <div><dt>Потолок начислений · 25%</dt><dd>{fmt(model.cap_kopeks)}</dd></div>
      </>}
      {model.people.map(p => {
        const breakdown = [];
        if (separateStageBudget && p.stage_kopeks != null && p.stage_kopeks > 0)
          breakdown.push('Основные работы · ' + fmt(p.direct_kopeks) + ', этапы · ' + money(p.stage_kopeks));
        if (separateStageBudget && p.rounding_kopeks)
          breakdown.push('округление до рубля · ' + payrollRounding(p.rounding_kopeks));
        return row(p.name, p.mechanic_id, p.kopeks, p.automatic_kopeks, p.override_kopeks, breakdown.join(', '));
      })}
      {missingEditorPerson && row(missingEditorPerson.label, missingEditorPerson.key, null, null, null)}
      {separateStageBudget && !!model.rounding_kopeks &&
        <div><dt>Округление до рубля</dt><dd>{payrollRounding(model.rounding_kopeks)}</dd></div>}
      <div><dt>Всего исполнителям</dt><dd>{fmt(model.total_kopeks)}</dd></div>
      {row('Премиальный фонд · 5%', 'reserve', model.reserve_kopeks, model.automatic_reserve_kopeks, model.override_reserve_kopeks,
        separateStageBudget ? 'Коммерческая «Цена» · ' + fmt(model.reserve_basis_kopeks) : undefined)}
      {row('доп прем', 'additional', additional, automaticAdditional, model.override_additional_kopeks,
        model.closed ? undefined : 'Предварительно · начислится при закрытии')}
      <div><dt>Всего в премиальный фонд</dt><dd>{fmt(model.reserve_kopeks == null || additional == null ? null : model.reserve_kopeks + additional)}</dd></div>
    </dl>
    {(model.excess_kopeks ?? 0) > 0 && <p class="notice">{separateStageBudget
      ? 'Начисления за основные работы выше лимита на '
      : 'Начисления выше потолка на '}{fmt(model.excess_kopeks)}.</p>}
    {(wrappingSteps || savedSteps) && <>
      <dl class="payroll-roles" aria-label="Внутренние этапы оклейки">
        <div><dt>Подготовка</dt><dd>{names(model.prep_ids)}</dd></div>
        <div><dt>Загрев</dt><dd>{names(model.heat_ids)}</dd></div>
      </dl>
      {!editor && !model.confirmed_wrapping_steps && <button type="button" class="button" disabled={!editable}
        onClick={() => begin('roles')}>Выбрать исполнителей подготовки и загрева</button>}
    </>}
    {editor?.key === 'roles' && <form class="payroll-editor" onSubmit={e => { e.preventDefault(); void save(); }}>
      <div class="payroll-role-grid">{(['p_prep_ids', 'p_heat_ids'] as const).map(field =>
        <RoleField key={field} name={field === 'p_prep_ids' ? 'Подготовка' : 'Загрев'} ids={editor.inputs[field]} roster={[...roster.values()]} disabled={busy}
          change={ids => setEditor({ ...editor, inputs: { ...editor.inputs, [field]: ids } })} />)}</div>
      {retainedOverrides(model.lines, editor.inputs).length < editor.inputs.p_amounts.length && <p class="notice">После снятия исполнителя его сумма исчезнет из расчёта.</p>}
      {stale && <p role="alert">Расчёт изменился. Проверьте актуальные суммы и откройте правку заново.</p>}
      <div class="button-row">
        <button class="button button-primary" type="submit" disabled={!editable}>Сохранить расчёт</button>
        <button class="button" type="button" disabled={busy} onClick={closeEditor}>Отмена</button>
      </div>
    </form>}
    {model.lines.length > 0 && <details><summary>Работы и ставки на дату выполнения</summary>
      <ul>{model.lines.map(line => <li key={line.task_id}><strong>{service(line.task_id)}</strong> · {dayLabel(line.work_date)} · {separateStageBudget && '«Цена» '}{fmt(line.basis_kopeks)}
        <p>{separateStageBudget && line.manual_shares != null
          ? 'Ручное распределение' + (line.manual_shares.length ? ' · ' + line.manual_shares.map(p =>
            (p.name || names([p.mechanic_id])) + (p.kopeks == null ? '' : ' · ' + money(p.kopeks))).join(', ') : '')
          : line.people.map(p => p.name + (p.rate_bp == null ? ' · ставка не задана' : ' · ' + (p.rate_bp / 100).toLocaleString('ru-RU') + '%')
            + (separateStageBudget && p.payout_kopeks != null ? ' · ' + money(p.payout_kopeks) : '')).join(', ')}</p>
      </li>)}</ul>
    </details>}
    <MechanicRates client={client} onSaved={refresh} />
    {model.history.length > 0 && <details><summary>История расчёта</summary><ol>{model.history.map(h => <li key={h.version}>
      {instantLabel(h.saved_at)} · {h.actor_name} · {h.operation === 'close' ? 'Закрытие' : 'Изменение'} · версия {h.version}
      {h.total_kopeks != null && <p>Исполнителям · {money(h.total_kopeks)}</p>}
      {h.people?.length ? <ul>{h.people.map(p => <li key={p.mechanic_id}>{p.name} · {fmt(p.kopeks)}</li>)}</ul> : null}
      {h.reserve_kopeks != null && <p>Премиальный фонд · {fmt(h.reserve_kopeks)}. Доп прем · {fmt(h.additional_kopeks)}</p>}
    </li>)}</ol></details>}
    {message && (!editor || editor.key === 'roles') && <p role="status">{message}</p>}
  </div>;
}
export function OrderPayroll(props: Props) {
  return <section class="order-payroll" aria-label="Начисления и премиальный фонд">
    <h3>Начисления и премиальный фонд</h3>
    <Calculation {...props} />
  </section>;
}
